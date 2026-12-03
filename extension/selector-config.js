;(function () {
  const fields = {
    vehicleType: {
      critical: true,
      control: 'select',
      labels: {
        'pt-BR': ['tipo de veículo', 'tipo de veiculo'],
        'en-US': ['vehicle type'],
        'es-ES': ['tipo de vehículo', 'tipo de vehiculo'],
      },
    },
    location: {
      critical: true,
      control: 'text',
      humanTyping: true,
      labels: {
        'pt-BR': ['localização', 'localizacao'],
        'en-US': ['location'],
        'es-ES': ['ubicación', 'ubicacion'],
      },
    },
    year: {
      critical: true,
      control: 'select',
      labels: { 'pt-BR': ['ano'], 'en-US': ['year'], 'es-ES': ['año', 'ano'] },
    },
    make: {
      critical: true,
      control: 'text',
      labels: {
        'pt-BR': ['fabricante', 'marca'],
        'en-US': ['make', 'manufacturer', 'brand'],
        'es-ES': ['marca', 'fabricante'],
      },
    },
    model: {
      critical: true,
      control: 'text',
      humanTyping: true,
      labels: { 'pt-BR': ['modelo'], 'en-US': ['model'], 'es-ES': ['modelo'] },
    },
    mileage: {
      critical: true,
      control: 'text',
      humanTyping: true,
      labels: {
        'pt-BR': [
          'quilometragem',
          'quilometragem do veículo',
          'quilometragem do veiculo',
          'quilômetros',
          'quilometros',
          'odômetro',
          'odometro',
        ],
        'en-US': ['mileage', 'odometer'],
        'es-ES': ['kilometraje', 'odómetro', 'odometro'],
      },
    },
    price: {
      critical: true,
      control: 'text',
      humanTyping: true,
      labels: { 'pt-BR': ['preço', 'preco'], 'en-US': ['price'], 'es-ES': ['precio'] },
    },
    transmission: {
      critical: true,
      control: 'select',
      labels: {
        'pt-BR': ['câmbio', 'cambio', 'transmissão', 'transmissao'],
        'en-US': ['transmission'],
        'es-ES': ['transmisión', 'transmision'],
      },
    },
    fuelType: {
      critical: true,
      control: 'select',
      labels: {
        'pt-BR': ['combustível', 'combustivel'],
        'en-US': ['fuel', 'fuel type'],
        'es-ES': ['combustible', 'tipo de combustible'],
      },
    },
    bodyType: {
      critical: true,
      control: 'select',
      labels: {
        'pt-BR': ['estilo da carroceria', 'carroceria'],
        'en-US': ['body style', 'body type'],
        'es-ES': ['tipo de carrocería', 'tipo de carroceria', 'carrocería', 'carroceria'],
      },
    },
    condition: {
      critical: true,
      control: 'select',
      labels: {
        'pt-BR': ['condição do veículo', 'condicao do veiculo', 'condição', 'condicao'],
        'en-US': ['vehicle condition', 'condition'],
        'es-ES': ['estado del vehículo', 'estado del vehiculo', 'condición', 'condicion'],
      },
    },
    exteriorColor: {
      critical: false,
      control: 'select',
      labels: {
        'pt-BR': ['cor externa'],
        'en-US': ['exterior color'],
        'es-ES': ['color exterior'],
      },
    },
    interiorColor: {
      critical: false,
      control: 'select',
      labels: {
        'pt-BR': ['cor interna'],
        'en-US': ['interior color'],
        'es-ES': ['color interior'],
      },
    },
    description: {
      critical: true,
      control: 'text',
      labels: {
        'pt-BR': ['descrição', 'descricao'],
        'en-US': ['description'],
        'es-ES': ['descripción', 'descripcion'],
      },
    },
  }

  const stages = {
    details: {
      pathPattern: '/marketplace/create/vehicle',
      excludedStepParams: ['audience'],
      headings: {
        'pt-BR': ['veiculo a venda', 'veículo à venda', 'criar classificado'],
        'en-US': ['vehicle for sale', 'create new listing'],
        'es-ES': ['vehiculo en venta', 'vehículo en venta', 'crear publicacion'],
      },
      advanceButton: {
        'pt-BR': ['avançar', 'avancar', 'próximo', 'proximo'],
        'en-US': ['next'],
        'es-ES': ['siguiente'],
      },
    },
    groups: {
      stepParam: 'audience',
      headings: {
        'pt-BR': ['anunciar em mais locais', 'anunciar nos seus grupos', 'listar em mais locais'],
        'en-US': ['list in more places', 'list in your groups'],
        'es-ES': ['publicar en mas lugares', 'publicar en más lugares', 'publicar en tus grupos'],
      },
      publishButton: {
        'pt-BR': ['postar', 'publicar'],
        'en-US': ['publish', 'post'],
        'es-ES': ['publicar'],
      },
      maxGroups: 20,
      nonGroupToggleHints: [
        'ocultar dos amigos',
        'hide from friends',
        'ocultar a amigos',
        'ocultar de amigos',
      ],
    },
    published: {
      pathPatterns: [
        '/marketplace/item/',
        '/marketplace/you/selling',
        '/marketplace/you/dashboard',
      ],
      confirmTexts: {
        'pt-BR': [
          'seu classificado foi publicado',
          'classificado publicado',
          'anuncio publicado',
          'anúncio publicado',
          'publicado no marketplace',
        ],
        'en-US': ['your listing is live', 'listing published', 'your listing has been published'],
        'es-ES': [
          'tu publicacion se publico',
          'tu publicación se publicó',
          'publicacion publicada',
        ],
      },
    },
  }

  globalThis.AUTOFLOW_SELECTOR_CONFIG = Object.freeze({
    version: '2026.12.2',
    fallbackLocale: 'pt-BR',
    supportedLocales: ['pt-BR', 'en-US', 'es-ES'],
    aliases: {
      'carro caminhonete': ['Carro/picape', 'Carro/Caminhonete'],
      'carro picape': ['Carro/picape', 'Carro/Caminhonete'],
      'outro veiculo': ['Outro'],
      hatch: ['Hatchback', 'Hatch'],
      perua: ['Perua/Station wagon', 'Perua'],
      automatico: ['Automático'],
      prateado: ['Prateado', 'Prata'],
    },
    fields,
    stages,
  })
})()
